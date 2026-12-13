import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import type { ChildProcess } from 'node:child_process';
import type {
  ApprovalRequest,
  AssistantItem,
  CompactionItem,
  EngineStatus,
  ID,
  Item,
  ModelInfo,
  NoticeItem,
  Provider,
  ReasoningItem,
  Thread,
  TodoItem,
  ToolItem,
} from '../../../shared/types.ts';
import type { EngineManager, EngineController } from '../manager.ts';
import type { Runtime } from '../../runtime.ts';
import type { ApprovalOutcome, Engine, NewItem, TurnContext, TurnInput, TurnOutcome } from '../types.ts';
import { handoffText, unseenItems, withHandoff } from '../handoff.ts';
import { killTree } from '../native/tools/shell.ts';
import { RpcError, RpcPeer, childEnv, providerProxyEnv, spawnCli } from '../proc.ts';
import type { ResolvedCli } from '../proc.ts';
import { CLI_DEFAULT_MODEL, engineOf } from '../../providers/registry.ts';
import { hasVersionSuffix, joinUrl } from '../../net.ts';
import { appVersion, dataDir } from '../../paths.ts';
import { HttpError, errMessage, firstLine, truncateMiddle } from '../../util.ts';
import { INSTALL_HINT, bundledCatalog, catalogDefault, codexHome, codexVersion, inspectUserConfig, locateCodex, toml, writeOfficialCatalog, writeProviderCatalog } from './binary.ts';
import type { CatalogModel, UserConfigFacts } from './binary.ts';
import {
  displayCommand,
  fastTier,
  fileDiffs,
  legacyFileDiffs,
  mcpResultText,
  patchTitle,
  permissionsFor,
  planTextTodos,
  planTodos,
  rateLimitWindows,
  sandboxPolicy,
  toModelInfo,
  turnErrorText,
  userInputs,
} from './mapper.ts';
import type { Permissions } from './mapper.ts';
import type {
  GetAccountRateLimitsResponse,
  GetAccountResponse,
  InitializeResponse,
  LegacyFileChange,
  LoginAccountResponse,
  Model,
  ModelListResponse,
  RateLimitSnapshot,
  RequestPermissionProfile,
  ReviewDecision,
  ThreadItem,
  ThreadStartResponse,
  ThreadTokenUsage,
  Turn,
  TurnError,
  TurnPlanStep,
  UserInputQuestion,
} from './protocol.ts';

// Drives the official Codex CLI through `codex app-server` (newline-delimited JSON-RPC over stdio).
// One app-server process per provider key: the official ChatGPT login, plus one per
// third-party Responses endpoint routed through Codex.

const OFFICIAL_KEY = 'openai';
const THIRD_PARTY_ID = 'sc';
const KEY_ENV = 'SC_CODEX_KEY';
const MAX_OUTPUT = 120_000;
const INTERRUPT_GRACE_MS = 5_000;

/** Variables that would make Codex bill an API key instead of the ChatGPT login. */
const OFFICIAL_STRIP = [/^OPENAI_API_KEY$/, /^CODEX_API_KEY$/, /^SC_CODEX_(?:KEY|HEADER_\d+)$/];

interface ServerSpec {
  key: string;
  official: boolean;
  cli: ResolvedCli;
  args: string[];
  env: NodeJS.ProcessEnv;
  fingerprint: string;
  /** Models Codex knows for this process (for context windows). */
  catalog: Map<string, CatalogModel>;
  defaultModel?: string;
  /** Per-thread overrides neutralising limits the user's config.toml set for another provider. */
  fixWindow: boolean;
}

/** One running `codex app-server`. */
class AppServer {
  readonly spec: ServerSpec;
  readonly proc: ChildProcess;
  readonly peer: RpcPeer;
  readonly loaded = new Set<string>();
  /** Per loaded thread, the thread-level options it was started or resumed with (see `ensureThread`). */
  readonly threadOptions = new Map<string, string>();
  readonly closed: Promise<void>;
  info?: InitializeResponse;
  exited = false;
  /** The last time something was asked of this process. */
  lastUsed = Date.now();
  /** Closed on purpose because it had nothing to do: its exit is not an error. */
  retired = false;
  private sandbox?: Promise<string>;

  constructor(spec: ServerSpec, host: CodexHost) {
    this.spec = spec;
    this.proc = spawnCli(spec.cli, spec.args, { env: spec.env, cwd: os.homedir() });
    this.closed = new Promise((resolve) => this.proc.once('close', () => resolve()));
    this.peer = new RpcPeer(this.proc, {
      name: 'codex app-server',
      jsonrpc: false,
      onNotification: (method, params) => host.onNotification(this, method, params),
      onRequest: (method, params) => host.onRequest(this, method, params),
      onExit: (code, tail) => host.onExit(this, code, tail),
    });
  }

  /** Readiness of Codex's Windows sandbox for this process's configuration. */
  sandboxStatus(): Promise<string> {
    this.sandbox ??= this.peer
      .request<{ status: string }>('windowsSandbox/readiness', undefined, 15_000)
      .then((r) => r?.status ?? 'ready')
      .catch(() => 'ready');
    return this.sandbox;
  }
}

function sha(s: string): string {
  return crypto.createHash('sha256').update(s).digest('hex').slice(0, 16);
}

/** Older CLIs let a selected profile override top-level config. Mirror our forced settings
 * there too. Newer versions reject legacy selectors themselves; do not edit the user's file. */
function applyProfileOverrides(args: string[], facts: UserConfigFacts): void {
  if (!facts.profile) return;
  // CLI override paths are dotted and cannot address a literal dot in a profile name.
  if (/[.=\r\n]/.test(facts.profile)) throw new Error('Select a Codex profile whose name contains no dots or equals signs.');
  for (const arg of args.filter((_, i) => args[i - 1] === '-c')) {
    const key = arg.split('=', 1)[0];
    if (key === 'model_provider' || key === 'model' || key === 'model_catalog_json' ||
        (facts.profileKeys?.includes(key.split('.')[0]) && (key === 'notify' || key === 'shell_environment_policy.exclude'))) {
      args.push('-c', `profiles.${facts.profile}.${arg}`);
    }
  }
}

/** A user or project profile must never silently route this turn to a different provider. */
function checkProvider(response: ThreadStartResponse, expected: string): void {
  const actual = response.modelProvider ?? response.thread.modelProvider;
  if (actual && actual !== expected) throw new Error(`Codex selected a different model provider than requested (${expected}). Check your Codex configuration.`);
}

function str(v: unknown): string | undefined {
  return typeof v === 'string' && v ? v : undefined;
}

// ───────────────────────────── one turn ─────────────────────────────

/** Translates the notifications of one Codex turn (or compaction) into transcript items. */
class TurnRun {
  readonly host: CodexHost;
  readonly server: AppServer;
  readonly threadId: string;
  readonly ctx: TurnContext;
  readonly mode: 'turn' | 'compact';
  readonly done: Promise<TurnOutcome>;
  turnId?: string;
  finished = false;
  private resolveDone!: (o: TurnOutcome) => void;
  private chain: Promise<void> = Promise.resolve();
  private items = new Map<string, Item>();
  /** Streamed text per transcript item, kept so updates never lose unflushed deltas. */
  private bufs = new Map<ID, { text?: string; output?: string }>();
  private reasoning = new Map<string, { index: number; sawSummary: boolean; startedAt?: number }>();
  private phases = new Map<string, AssistantItem['phase']>();
  private started = new Map<string, number>();
  private todo?: TodoItem;
  private retryNotice?: NoticeItem;
  private compaction?: CompactionItem;
  private lastError?: string;
  private interruptRequested = false;
  private interruptSent = false;
  private timers: NodeJS.Timeout[] = [];

  /** A model the account's plan does not include is remembered, so it stops being the first choice. */
  private noteRefusal(err: TurnError | null | undefined): void {
    if (!err || !this.server.spec.official) return;
    const refused = err.codexErrorInfo === 'modelNotFound' || /model is not supported when using codex|not available (to|for) (the|this|your) account/i.test(err.message ?? '');
    if (refused) this.host.noteRefusedModel(modelParam(this.ctx) ?? this.server.spec.defaultModel);
  }

  constructor(host: CodexHost, server: AppServer, threadId: string, ctx: TurnContext, mode: 'turn' | 'compact') {
    this.host = host;
    this.server = server;
    this.threadId = threadId;
    this.ctx = ctx;
    this.mode = mode;
    this.done = new Promise((resolve) => (this.resolveDone = resolve));
  }

  finish(o: TurnOutcome): void {
    if (this.finished) return;
    this.finished = true;
    for (const t of this.timers) clearTimeout(t);
    this.resolveDone(o);
  }

  dispose(): void {
    for (const t of this.timers) clearTimeout(t);
  }

  setTurnId(id: string): void {
    this.turnId ??= id;
    if (!this.interruptRequested) return;
    // Given up on before Codex said which turn it started: that turn still has to be stopped,
    // and what it sends from now on kept out of the next one.
    if (this.finished) this.host.markStale(this.turnId);
    this.sendInterrupt();
  }

  requestInterrupt(): void {
    if (this.finished) return;
    this.interruptRequested = true;
    if (this.turnId) this.sendInterrupt();
    // Codex normally answers with turn/completed (interrupted); do not wait forever, and
    // keep whatever that turn still sends out of the next one.
    this.timers.push(
      setTimeout(() => {
        if (this.turnId) this.host.markStale(this.turnId);
        this.finish({ status: 'interrupted' });
      }, INTERRUPT_GRACE_MS),
    );
  }

  private sendInterrupt(): void {
    if (this.interruptSent || !this.turnId) return;
    this.interruptSent = true;
    this.server.peer.request('turn/interrupt', { threadId: this.threadId, turnId: this.turnId }, 10_000).catch(() => {});
  }

  /** Notifications are handled strictly in order (creating an item is asynchronous). */
  onNotification(method: string, params: any): void {
    this.chain = this.chain
      .then(() => this.handle(method, params))
      .catch((e) => console.error(`[codex] ${method} handling failed:`, errMessage(e)));
  }

  // ───── item bookkeeping ─────

  private async add<T extends Item['type']>(codexId: string | undefined, item: Extract<NewItem, { type: T }>): Promise<Extract<Item, { type: T }>> {
    const it = await this.ctx.add<T>(item);
    if (codexId) this.items.set(codexId, it);
    return it;
  }

  /** Persist a changed item; while it still streams, carry the text received so far. */
  private async put<T extends Item>(item: T): Promise<T> {
    const b = this.bufs.get(item.id);
    if (b?.text !== undefined && (item.type === 'assistant' || item.type === 'reasoning')) item.text = b.text;
    if (b?.output !== undefined && item.type === 'tool') item.output = b.output;
    return this.ctx.update(item);
  }

  /** Persist an item's final state (its full text replaces whatever was streamed). */
  private settle<T extends Item>(item: T): Promise<T> {
    this.bufs.delete(item.id);
    return this.ctx.update(item);
  }

  private stream(item: Item, field: 'text' | 'output', delta: string): void {
    if (!delta) return;
    const b = this.bufs.get(item.id) ?? {};
    const prev = b[field] ?? '';
    if (prev.length > MAX_OUTPUT * 2) return;
    b[field] = prev + delta;
    this.bufs.set(item.id, b);
    this.ctx.delta(item.id, field, delta);
  }

  private async tool(codexId: string, make: () => Omit<Extract<NewItem, { type: 'tool' }>, 'type' | 'status'>): Promise<ToolItem> {
    const cur = this.items.get(codexId);
    if (cur?.type === 'tool') return cur;
    return this.add<'tool'>(codexId, { type: 'tool', status: 'running', ...make() });
  }

  private async assistant(codexId: string): Promise<AssistantItem> {
    const cur = this.items.get(codexId);
    if (cur?.type === 'assistant') return cur;
    return this.add<'assistant'>(codexId, { type: 'assistant', text: '', streaming: true, phase: this.phases.get(codexId) });
  }

  private async reasoningItem(codexId: string): Promise<ReasoningItem> {
    const cur = this.items.get(codexId);
    if (cur?.type === 'reasoning') return cur;
    return this.add<'reasoning'>(codexId, { type: 'reasoning', text: '', streaming: true });
  }

  // ───── notifications ─────

  private async handle(method: string, p: any): Promise<void> {
    if (this.finished && method !== 'turn/completed') return;
    switch (method) {
      case 'turn/started':
        if (p?.turn?.id) this.setTurnId(p.turn.id);
        return;
      case 'item/started':
        if (this.foreign(p)) return;
        if (typeof p.startedAtMs === 'number' && p.item?.id) this.started.set(p.item.id, p.startedAtMs);
        return this.itemStarted(p.item as ThreadItem);
      case 'item/completed':
        if (this.foreign(p)) return;
        return this.itemCompleted(p.item as ThreadItem, typeof p.completedAtMs === 'number' ? p.completedAtMs : Date.now());
      case 'item/agentMessage/delta': {
        if (this.foreign(p)) return;
        const it = await this.assistant(p.itemId);
        this.stream(it, 'text', String(p.delta ?? ''));
        return;
      }
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta': {
        if (this.foreign(p)) return;
        const st = this.reasoning.get(p.itemId) ?? { index: -1, sawSummary: false };
        this.reasoning.set(p.itemId, st);
        const summary = method === 'item/reasoning/summaryTextDelta';
        // Raw reasoning text is only shown when the model gives no summary.
        if (!summary && st.sawSummary) return;
        const idx = Number(summary ? p.summaryIndex : p.contentIndex) || 0;
        const it = await this.reasoningItem(p.itemId);
        const sep = st.index >= 0 && idx !== st.index ? '\n\n' : '';
        if (summary) st.sawSummary = true;
        st.index = idx;
        this.stream(it, 'text', sep + String(p.delta ?? ''));
        return;
      }
      case 'item/commandExecution/outputDelta': {
        if (this.foreign(p)) return;
        const it = await this.tool(p.itemId, () => ({ kind: 'shell', name: 'shell', title: 'command' }));
        this.stream(it, 'output', String(p.delta ?? ''));
        return;
      }
      case 'item/mcpToolCall/progress': {
        if (this.foreign(p)) return;
        const it = this.items.get(p.itemId);
        if (it?.type === 'tool' && p.message) this.stream(it, 'output', `${p.message}\n`);
        return;
      }
      case 'item/fileChange/patchUpdated': {
        if (this.foreign(p)) return;
        const it = this.items.get(p.itemId);
        if (it?.type === 'tool' && Array.isArray(p.changes)) {
          it.diffs = fileDiffs(p.changes);
          it.title = patchTitle(it.diffs, this.ctx.cwd) || it.title;
          await this.put(it);
        }
        return;
      }
      case 'turn/plan/updated': {
        if (this.foreign(p)) return;
        const todos = planTodos((p.plan ?? []) as TurnPlanStep[]);
        if (!todos.length) return;
        if (this.todo) {
          this.todo.todos = todos;
          this.todo.explanation = str(p.explanation);
          this.todo = await this.put(this.todo);
        } else this.todo = await this.add<'todo'>(undefined, { type: 'todo', todos, explanation: str(p.explanation) });
        return;
      }
      case 'thread/tokenUsage/updated':
        return this.usage(p.tokenUsage as ThreadTokenUsage);
      case 'thread/compacted':
        if (!this.compaction) this.compaction = await this.add<'compaction'>(undefined, { type: 'compaction', auto: this.mode !== 'compact' });
        if (this.mode === 'compact') this.settleCompaction();
        return;
      case 'error': {
        if (this.foreign(p)) return;
        const msg = turnErrorText(p.error);
        if (p.willRetry) {
          const text = `${msg} — Codex is retrying…`;
          if (this.retryNotice) {
            this.retryNotice.text = text;
            this.retryNotice = await this.put(this.retryNotice);
          } else this.retryNotice = await this.add<'notice'>(undefined, { type: 'notice', level: 'warn', text, code: 'RETRY' });
        } else {
          this.lastError = msg;
          this.noteRefusal(p.error);
        }
        return;
      }
      case 'warning':
        if (p?.message) await this.ctx.notice('warn', String(p.message), 'CODEX_WARNING');
        return;
      case 'model/rerouted':
        await this.ctx.notice('info', `Codex switched this turn from ${p.fromModel} to ${p.toModel}${p.reason ? ` (${typeof p.reason === 'string' ? p.reason : JSON.stringify(p.reason)})` : ''}.`, 'CODEX_REROUTED');
        return;
      case 'turn/completed': {
        const turn = p?.turn as Turn | undefined;
        if (!turn || (this.turnId && turn.id !== this.turnId) || this.host.staleTurns.has(turn.id)) return;
        this.turnId ??= turn.id;
        if (turn.status === 'failed') {
          this.noteRefusal(turn.error);
          this.finish({ status: 'failed', error: turn.error ? turnErrorText(turn.error) : (this.lastError ?? 'The Codex turn failed.') });
        }
        else if (turn.status === 'interrupted') this.finish({ status: 'interrupted' });
        else {
          if (this.server.spec.official) this.host.noteWorkingModel(modelParam(this.ctx) ?? this.server.spec.defaultModel);
          this.finish({ status: 'completed' });
        }
        return;
      }
      default:
        return;
    }
  }

  /** Events of another turn on the same thread (shouldn't happen, but never mix them in). */
  private foreign(p: any): boolean {
    if (!p?.turnId) return false;
    return (!!this.turnId && p.turnId !== this.turnId) || this.host.staleTurns.has(p.turnId);
  }

  private async itemStarted(item: ThreadItem): Promise<void> {
    if (!item?.id) return;
    const cwd = this.ctx.cwd;
    switch (item.type) {
      case 'agentMessage':
        this.phases.set(item.id, item.phase === 'commentary' ? 'commentary' : item.phase === 'final_answer' ? 'final' : undefined);
        return;
      case 'reasoning':
        this.reasoning.set(item.id, { index: -1, sawSummary: false, startedAt: this.started.get(item.id) ?? Date.now() });
        return;
      case 'commandExecution':
        await this.tool(item.id, () => ({ kind: 'shell', name: 'shell', title: displayCommand(item.command), input: { command: item.command, cwd: item.cwd } }));
        return;
      case 'fileChange': {
        const diffs = fileDiffs(item.changes ?? []);
        await this.tool(item.id, () => ({ kind: 'patch', name: 'apply_patch', title: patchTitle(diffs, cwd) || 'apply_patch', diffs }));
        return;
      }
      case 'mcpToolCall':
        await this.tool(item.id, () => ({ kind: 'mcp', name: item.tool, title: item.tool, source: item.server, input: item.arguments }));
        return;
      case 'dynamicToolCall':
        await this.tool(item.id, () => ({ kind: 'other', name: item.tool, title: item.tool, input: item.arguments }));
        return;
      case 'collabAgentToolCall':
        await this.tool(item.id, () => ({ kind: 'task', name: item.tool, title: firstLine(item.prompt ?? '', 120) || item.tool, source: item.model ?? undefined }));
        return;
      case 'webSearch':
        await this.tool(item.id, () => ({ kind: 'web_search', name: 'web_search', title: searchTitle(item) }));
        return;
      case 'imageView':
        await this.tool(item.id, () => ({ kind: 'image', name: 'view_image', title: item.path }));
        return;
      case 'imageGeneration':
        await this.tool(item.id, () => ({ kind: 'image', name: 'image_generation', title: firstLine(item.revisedPrompt ?? '', 120) || 'Generating an image' }));
        return;
      case 'contextCompaction':
        if (!this.compaction) this.compaction = await this.add<'compaction'>(item.id, { type: 'compaction', auto: this.mode !== 'compact', streaming: true });
        return;
      case 'enteredReviewMode':
        await this.ctx.notice('info', 'Codex started a review.', 'CODEX_REVIEW');
        return;
      default:
        return;
    }
  }

  private async itemCompleted(item: ThreadItem, completedAt: number): Promise<void> {
    if (!item?.id) return;
    const startedAt = this.started.get(item.id);
    const elapsed = startedAt ? Math.max(0, completedAt - startedAt) : undefined;
    switch (item.type) {
      case 'agentMessage': {
        const text = item.text || this.bufs.get(this.items.get(item.id)?.id ?? '')?.text || '';
        if (!text && !this.items.has(item.id)) return;
        const it = await this.assistant(item.id);
        it.text = text;
        it.streaming = false;
        if (item.phase === 'commentary') it.phase = 'commentary';
        else if (item.phase === 'final_answer') it.phase = 'final';
        await this.settle(it);
        return;
      }
      case 'reasoning': {
        const st = this.reasoning.get(item.id);
        const cur = this.items.get(item.id);
        const text = (item.summary ?? []).filter(Boolean).join('\n\n') || (item.content ?? []).filter(Boolean).join('\n\n') || (cur ? this.bufs.get(cur.id)?.text : '') || '';
        if (!text && !cur) return;
        const it = await this.reasoningItem(item.id);
        it.text = text;
        it.streaming = false;
        const t0 = st?.startedAt ?? startedAt;
        if (t0) it.durationMs = Math.max(0, completedAt - t0);
        await this.settle(it);
        return;
      }
      case 'plan': {
        const todos = planTextTodos(item.text ?? '');
        if (todos.length >= 2) await this.add<'todo'>(item.id, { type: 'todo', todos });
        else if (item.text) await this.add<'assistant'>(item.id, { type: 'assistant', text: item.text, phase: 'final' });
        return;
      }
      case 'commandExecution': {
        const it = await this.tool(item.id, () => ({ kind: 'shell', name: 'shell', title: displayCommand(item.command), input: { command: item.command, cwd: item.cwd } }));
        const full = item.aggregatedOutput ?? this.bufs.get(it.id)?.output ?? '';
        const out = truncateMiddle(full, MAX_OUTPUT);
        it.output = out.text;
        if (out.truncated) it.outputTruncated = true;
        it.exitCode = item.exitCode;
        it.durationMs = item.durationMs ?? elapsed;
        it.status = item.status === 'declined' ? 'declined' : item.status === 'failed' ? 'failed' : 'completed';
        await this.settle(it);
        this.ctx.filesChanged();
        return;
      }
      case 'fileChange': {
        const diffs = fileDiffs(item.changes ?? []);
        const it = await this.tool(item.id, () => ({ kind: 'patch', name: 'apply_patch', title: patchTitle(diffs, this.ctx.cwd) || 'apply_patch' }));
        if (diffs.length) {
          it.diffs = diffs;
          it.title = patchTitle(diffs, this.ctx.cwd) || it.title;
        }
        it.status = item.status === 'declined' ? 'declined' : item.status === 'failed' ? 'failed' : 'completed';
        it.durationMs = elapsed;
        await this.settle(it);
        if (it.status === 'completed') {
          const d = it.diffs ?? [];
          this.ctx.filesChanged({ added: d.reduce((n, x) => n + x.added, 0), removed: d.reduce((n, x) => n + x.removed, 0) });
        }
        return;
      }
      case 'mcpToolCall': {
        const it = await this.tool(item.id, () => ({ kind: 'mcp', name: item.tool, title: item.tool, source: item.server, input: item.arguments }));
        const text = item.error?.message ?? mcpResultText(item.result) ?? '';
        it.output = truncateMiddle(text, MAX_OUTPUT).text;
        it.status = item.status === 'failed' || item.error ? 'failed' : 'completed';
        if (item.error) it.error = item.error.message;
        it.durationMs = item.durationMs ?? elapsed;
        await this.settle(it);
        this.ctx.filesChanged();
        return;
      }
      case 'dynamicToolCall': {
        const it = await this.tool(item.id, () => ({ kind: 'other', name: item.tool, title: item.tool, input: item.arguments }));
        const texts = (item.contentItems ?? []).map((c: any) => (typeof c?.text === 'string' ? c.text : '')).filter(Boolean);
        if (texts.length) it.output = truncateMiddle(texts.join('\n'), MAX_OUTPUT).text;
        it.status = item.status === 'failed' || item.success === false ? 'failed' : 'completed';
        it.durationMs = item.durationMs ?? elapsed;
        await this.settle(it);
        return;
      }
      case 'collabAgentToolCall': {
        const it = await this.tool(item.id, () => ({ kind: 'task', name: item.tool, title: firstLine(item.prompt ?? '', 120) || item.tool }));
        it.status = /fail|error/i.test(item.status) ? 'failed' : 'completed';
        it.durationMs = elapsed;
        await this.settle(it);
        return;
      }
      case 'webSearch': {
        const it = await this.tool(item.id, () => ({ kind: 'web_search', name: 'web_search', title: searchTitle(item) }));
        it.title = searchTitle(item) || it.title;
        it.status = 'completed';
        it.durationMs = elapsed;
        await this.settle(it);
        return;
      }
      case 'imageView': {
        const it = await this.tool(item.id, () => ({ kind: 'image', name: 'view_image', title: item.path }));
        it.status = 'completed';
        await this.settle(it);
        return;
      }
      case 'imageGeneration': {
        const it = await this.tool(item.id, () => ({ kind: 'image', name: 'image_generation', title: firstLine(item.revisedPrompt ?? '', 120) || 'Image' }));
        it.status = /fail/i.test(item.status ?? '') ? 'failed' : 'completed';
        if (item.savedPath) it.output = item.savedPath;
        it.durationMs = elapsed;
        await this.settle(it);
        return;
      }
      case 'contextCompaction': {
        const c = this.compaction ?? (await this.add<'compaction'>(item.id, { type: 'compaction', auto: this.mode !== 'compact' }));
        c.streaming = false;
        this.compaction = await this.settle(c);
        if (this.mode === 'compact') this.settleCompaction();
        return;
      }
      case 'exitedReviewMode':
        if (item.review) await this.add<'assistant'>(item.id, { type: 'assistant', text: item.review, phase: 'final' });
        return;
      default:
        return;
    }
  }

  /** A manual compaction is done once Codex reports it, even if no turn/completed follows. */
  private settleCompaction(): void {
    this.timers.push(setTimeout(() => this.finish({ status: 'completed' }), 3_000));
  }

  private usage(u: ThreadTokenUsage | undefined): void {
    if (!u?.last) return;
    // Codex repeats the last breakdown when nothing new happened (e.g. with rate-limit
    // updates); the running total tells a new model call apart from a repeat.
    const prev = Number(this.ctx.thread.engineState?.codexTotalTokens ?? -1);
    if (u.total && u.total.totalTokens === prev) return;
    const l = u.last;
    this.ctx.addUsage({
      inputTokens: l.inputTokens ?? 0,
      outputTokens: l.outputTokens ?? 0,
      cachedTokens: l.cachedInputTokens ?? 0,
      cacheWriteTokens: l.cacheWriteInputTokens || undefined,
      reasoningTokens: l.reasoningOutputTokens ?? 0,
      contextTokens: l.totalTokens ?? (l.inputTokens ?? 0) + (l.outputTokens ?? 0),
      contextWindow: u.modelContextWindow ?? undefined,
    });
    if (u.total) this.ctx.setEngineState({ codexTotalTokens: u.total.totalTokens });
  }

  // ───── server requests (approvals, questions) ─────

  async onRequest(method: string, p: any): Promise<unknown> {
    // Make sure the item the request refers to exists first.
    await this.chain.catch(() => {});
    switch (method) {
      case 'item/commandExecution/requestApproval': {
        const tool = await this.tool(String(p.itemId), () => ({ kind: 'shell', name: 'shell', title: displayCommand(p.command ?? 'command'), input: { command: p.command, cwd: p.cwd } }));
        const net = p.networkApprovalContext;
        const reason = net ? `Network access to ${net.host}${p.reason ? ` — ${p.reason}` : ''}` : (str(p.reason) ?? undefined);
        const out = await this.ask(tool, { kind: net ? 'network' : 'command', reason });
        return { decision: out === 'cancel' ? 'cancel' : out.decision === 'deny' ? 'decline' : out.decision === 'allow' ? 'accept' : 'acceptForSession' };
      }
      case 'item/fileChange/requestApproval': {
        const tool = await this.tool(String(p.itemId), () => ({ kind: 'patch', name: 'apply_patch', title: 'apply_patch' }));
        const reason = str(p.reason) ?? (p.grantRoot ? `Allow writing under ${p.grantRoot}` : undefined);
        const out = await this.ask(tool, { kind: 'edit', reason });
        return { decision: out === 'cancel' ? 'cancel' : out.decision === 'deny' ? 'decline' : out.decision === 'allow' ? 'accept' : 'acceptForSession' };
      }
      case 'execCommandApproval': {
        const cmd = Array.isArray(p.command) ? p.command.join(' ') : String(p.command ?? 'command');
        const tool = await this.tool(String(p.callId), () => ({ kind: 'shell', name: 'shell', title: displayCommand(cmd), input: { command: p.command, cwd: p.cwd } }));
        const out = await this.ask(tool, { kind: 'command', reason: str(p.reason) });
        return { decision: legacyDecision(out) };
      }
      case 'applyPatchApproval': {
        const diffs = legacyFileDiffs((p.fileChanges ?? {}) as Record<string, LegacyFileChange>);
        const tool = await this.tool(String(p.callId), () => ({ kind: 'patch', name: 'apply_patch', title: patchTitle(diffs, this.ctx.cwd) || 'apply_patch', diffs }));
        if (!tool.diffs?.length && diffs.length) tool.diffs = diffs;
        const out = await this.ask(tool, { kind: 'edit', reason: str(p.reason) ?? (p.grantRoot ? `Allow writing under ${p.grantRoot}` : undefined) });
        return { decision: legacyDecision(out) };
      }
      case 'item/permissions/requestApproval': {
        const perms = (p.permissions ?? {}) as RequestPermissionProfile;
        const parts: string[] = [];
        if (perms.network?.enabled) parts.push('network access');
        if (perms.fileSystem?.write?.length) parts.push(`write access to ${perms.fileSystem.write.join(', ')}`);
        if (perms.fileSystem?.read?.length) parts.push(`read access to ${perms.fileSystem.read.join(', ')}`);
        const what = parts.join('; ') || 'additional permissions';
        const tool = await this.tool(String(p.itemId), () => ({ kind: 'other', name: 'request_permissions', title: `Requests ${what}` }));
        const out = await this.ask(tool, { kind: perms.network?.enabled && parts.length === 1 ? 'network' : 'tool', reason: str(p.reason) ?? `Codex asks for ${what}.` });
        if (out === 'cancel' || out.decision === 'deny') return { permissions: {}, scope: 'turn' };
        const granted: Record<string, unknown> = {};
        if (perms.network) granted.network = perms.network;
        if (perms.fileSystem) granted.fileSystem = perms.fileSystem;
        return { permissions: granted, scope: out.decision === 'allow' ? 'turn' : 'session' };
      }
      case 'item/tool/requestUserInput': {
        const qs = (Array.isArray(p.questions) ? p.questions : []) as UserInputQuestion[];
        const tool = await this.tool(String(p.itemId), () => ({ kind: 'question', name: 'request_user_input', title: qs[0]?.header || firstLine(qs[0]?.question ?? 'Question', 120) }));
        const questions: NonNullable<ApprovalRequest['questions']> = qs.map((q) => ({
          id: q.id,
          question: q.question,
          header: q.header || undefined,
          options: q.options?.map((o) => ({ label: o.label, description: o.description || undefined })),
          multiSelect: false,
        }));
        const out = await this.ask(tool, { kind: 'question', questions }, true);
        const answers: Record<string, { answers: string[] }> = {};
        if (out !== 'cancel' && out.decision !== 'deny') for (const q of qs) answers[q.id] = { answers: out.answers?.[q.id] ?? [] };
        tool.status = out === 'cancel' ? 'cancelled' : out.decision === 'deny' ? 'declined' : 'completed';
        tool.output = Object.entries(answers)
          .map(([k, v]) => `${qs.find((q) => q.id === k)?.header || k}: ${v.answers.join(', ')}`)
          .join('\n');
        await this.settle(tool);
        return { answers };
      }
      case 'mcpServer/elicitation/request': {
        if (p.mode !== 'url') {
          await this.ctx.notice('warn', `The MCP server “${p.serverName}” asked for form input, which Super Codex cannot show; the request was declined.`, 'CODEX_ELICITATION');
          return { action: 'decline', content: null, _meta: null };
        }
        const tool = await this.add<'tool'>(undefined, { type: 'tool', kind: 'mcp', name: 'elicitation', title: firstLine(String(p.message ?? 'Open link'), 120), source: p.serverName, status: 'running' });
        const out = await this.ask(tool, { kind: 'tool', reason: `${p.message ?? ''}\n${p.url ?? ''}`.trim() }, true);
        tool.status = out === 'cancel' ? 'cancelled' : out.decision === 'deny' ? 'declined' : 'completed';
        await this.settle(tool);
        return { action: out === 'cancel' ? 'cancel' : out.decision === 'deny' ? 'decline' : 'accept', content: null, _meta: null };
      }
      default:
        throw new RpcError(-32601, `Super Codex does not handle ${method}`);
    }
  }

  /** Ask the user; `'cancel'` when the turn ended or was interrupted meanwhile. */
  private async ask(tool: ToolItem, req: Omit<ApprovalRequest, 'id' | 'state'>, keepStatus = false): Promise<ApprovalOutcome | 'cancel'> {
    if (this.finished || this.ctx.signal.aborted) return 'cancel';
    const b = this.bufs.get(tool.id);
    if (b?.output !== undefined) tool.output = b.output;
    let out: ApprovalOutcome;
    try {
      out = await this.ctx.requestApproval(tool, req);
    } catch {
      return 'cancel';
    }
    if (!keepStatus) {
      tool.status = out.decision === 'deny' ? 'declined' : 'running';
      await this.put(tool);
    }
    return out;
  }
}

function legacyDecision(out: ApprovalOutcome | 'cancel'): ReviewDecision {
  if (out === 'cancel') return 'abort';
  if (out.decision === 'deny') return { denied: { rejection: out.timedOut ? 'Nobody answered the approval request within a minute, so this action was skipped.' : 'The user declined this action.' } };
  return out.decision === 'allow' ? 'approved' : 'approved_for_session';
}

function searchTitle(item: Extract<ThreadItem, { type: 'webSearch' }>): string {
  const a = item.action;
  if (a?.type === 'openPage' && a.url) return a.url;
  if (a?.type === 'findInPage') return [a.pattern, a.url].filter(Boolean).join(' · ');
  return item.query || a?.query || a?.queries?.join(' · ') || 'Web search';
}

// ───────────────────────────── processes, account, routing ─────────────────────────────

export interface CodexHostOptions {
  /** Explicit binary (tests); otherwise settings → bundled install → PATH. */
  binary?: string;
  /**
   * An app-server nothing has been asked of for this long is closed; the next turn starts one
   * again, which resumes its thread. 0 = never.
   */
  idleMs?: number;
  /** The same for an app-server that holds no thread (started only to read the account). */
  spareIdleMs?: number;
}

class CodexHost {
  readonly runtime: Runtime;
  readonly manager: EngineManager;
  readonly runs = new Map<string, TurnRun>();
  /** Turns given up on (interrupt not acknowledged in time); their late events are ignored. */
  readonly staleTurns = new Set<string>();
  private servers = new Map<string, AppServer>();
  private starting = new Map<string, Promise<AppServer>>();
  private closing = false;
  /** Bumped by every shutdown: a process that finishes starting under an older one is closed again. */
  private generation = 0;
  private st: EngineStatus = { id: 'codex', label: 'Codex', installed: false, login: { state: 'unknown' } };
  private limits = new Map<string, RateLimitSnapshot>();
  /** Count of pushed rate-limit updates, so a slower read never overwrites a newer push. */
  private limitPushes = 0;
  private mainLimit = 'codex';
  private fastTiers = new Map<string, string>();
  private loginId?: string;
  private loginCancelled = false;
  private accountTimer?: NodeJS.Timeout;
  private warned = new Set<string>();
  private sandboxNoticed = new Set<string>();
  private readonly binary?: string;
  private readonly idleMs: number;
  private readonly spareIdleMs: number;
  private idleTimer?: NodeJS.Timeout;
  /** Model list as Codex last reported it, before reordering. */
  private listed: ModelInfo[] = [];
  /** Models the backend refused for this account (plan limits): model → when. Listed last for a few days. */
  private refused?: Map<string, number>;

  constructor(runtime: Runtime, manager: EngineManager, opts: CodexHostOptions = {}) {
    this.runtime = runtime;
    this.manager = manager;
    this.binary = opts.binary;
    this.idleMs = opts.idleMs ?? 10 * 60_000;
    this.spareIdleMs = opts.spareIdleMs ?? 60_000;
  }

  status(): EngineStatus {
    return structuredClone(this.st);
  }

  markStale(turnId: string): void {
    this.staleTurns.add(turnId);
    if (this.staleTurns.size > 200) this.staleTurns.delete(this.staleTurns.values().next().value!);
  }

  private changed(): void {
    this.manager.changed();
  }

  // ───── binary & launch configuration ─────

  private locate(): { cli?: ResolvedCli; error?: string } {
    return this.binary ? locateCodex(this.runtime.store.settings, this.binary) : locateCodex(this.runtime.store.settings);
  }

  private needCli(): ResolvedCli {
    const loc = this.locate();
    if (!loc.cli) throw new Error(loc.error ?? `The Codex CLI is not installed. Install it with \`${INSTALL_HINT}\`, or set its path in the settings.`);
    return loc.cli;
  }

  private baseEnv(extra: Record<string, string | undefined>, strip: RegExp[] = []): NodeJS.ProcessEnv {
    const settings = this.runtime.store.settings;
    const home = settings.codex.home?.trim() ? codexHome(settings) : undefined;
    return childEnv(settings, { ...(home ? { CODEX_HOME: home } : {}), ...extra }, strip);
  }

  private facts(): UserConfigFacts {
    return inspectUserConfig(codexHome(this.runtime.store.settings));
  }

  /** The official ChatGPT-login process, with the user's third-party config.toml settings neutralised. */
  async officialSpec(): Promise<ServerSpec> {
    const cli = this.needCli();
    const settings = this.runtime.store.settings;
    const env = this.baseEnv({}, OFFICIAL_STRIP);
    const facts = this.facts();
    const version = await codexVersion(cli, env);
    let models = await bundledCatalog(cli, version, env);
    const foreign = !!facts.modelProvider && facts.modelProvider !== OFFICIAL_KEY;
    const args = ['app-server', '-c', `model_provider=${toml(OFFICIAL_KEY)}`];
    // A model catalog in config.toml replaces Codex's own list (and stops it refreshing).
    if (facts.hasCatalog) {
      const own = await writeOfficialCatalog(codexHome(settings), models).catch((e) => {
        console.error('[codex] could not write the official model catalog:', errMessage(e));
        return undefined;
      });
      if (own) {
        models = own.models;
        args.push('-c', `model_catalog_json=${toml(own.file)}`);
      }
    }
    const catalog = new Map(models.map((m) => [m.slug, m]));
    const def = catalogDefault(models);
    if (facts.model && def && (foreign || (catalog.size && !catalog.has(facts.model)))) args.push('-c', `model=${toml(def)}`);
    // Super Codex notifies on its own; the user's notify hook belongs to their own Codex sessions.
    if (facts.hasNotify) args.push('-c', 'notify=[]');
    applyProfileOverrides(args, facts);
    const fixWindow = foreign && (facts.hasContextWindow || facts.hasAutoCompactLimit);
    const fingerprint = sha(JSON.stringify({ cli: cli.resolved, args, home: settings.codex.home, proxy: settings.proxy }));
    return { key: OFFICIAL_KEY, official: true, cli, args, env, fingerprint, catalog, defaultModel: def, fixWindow };
  }

  /** A third-party Responses endpoint driven through Codex, keyed by provider. */
  async providerSpec(p: Provider): Promise<ServerSpec> {
    const cli = this.needCli();
    const settings = this.runtime.store.settings;
    const base = p.baseUrl?.trim();
    if (!base) throw new Error(`The provider “${p.name}” has no base URL.`);
    const baseUrl = hasVersionSuffix(base) ? base.replace(/\/+$/, '') : joinUrl(base, 'v1');
    const extra: Record<string, string | undefined> = { ...p.env, ...providerProxyEnv(p.proxy) };
    const args = ['app-server', '-c', `model_provider=${toml(THIRD_PARTY_ID)}`];
    const pre = `model_providers.${THIRD_PARTY_ID}`;
    args.push('-c', `${pre}.name=${toml(p.name || 'Custom')}`, '-c', `${pre}.base_url=${toml(baseUrl)}`, '-c', `${pre}.wire_api="responses"`);
    // Secrets travel in the child's environment only, never on the command line.
    if (p.apiKey) {
      args.push('-c', `${pre}.env_key=${toml(KEY_ENV)}`);
      extra[KEY_ENV] = p.apiKey;
    }
    const headers = Object.entries(p.headers ?? {}).filter(([k]) => k.trim());
    if (headers.length) {
      const map: Record<string, string> = {};
      headers.forEach(([k, v], i) => {
        map[k] = `SC_CODEX_HEADER_${i}`;
        extra[`SC_CODEX_HEADER_${i}`] = v;
      });
      args.push('-c', `${pre}.env_http_headers=${toml(map)}`);
    }
    const env = this.baseEnv(extra, OFFICIAL_STRIP);
    const facts = this.facts();
    const version = await codexVersion(cli, env);
    const models = p.models.filter((m) => m.id !== CLI_DEFAULT_MODEL);
    let catalog = new Map<string, CatalogModel>();
    if (models.length) {
      const bundled = await bundledCatalog(cli, version, env);
      const written = await writeProviderCatalog(p.id, models, bundled);
      catalog = new Map(written.models.map((m) => [m.slug, m]));
      args.push('-c', `model_catalog_json=${toml(written.file)}`);
    }
    const def = (p.defaultModel && p.defaultModel !== CLI_DEFAULT_MODEL ? p.defaultModel : undefined) ?? models.find((m) => !m.hidden)?.id;
    if (def) args.push('-c', `model=${toml(def)}`);
    if (facts.hasNotify) args.push('-c', 'notify=[]');
    // Only the provider transport consumes these variables. Preserve user exclusions.
    const exclude = [...new Set([...(facts.shellExclude ?? []), KEY_ENV, 'SC_CODEX_HEADER_*'])];
    args.push('-c', `shell_environment_policy.exclude=${toml(exclude)}`);
    applyProfileOverrides(args, facts);
    const fixWindow = facts.hasContextWindow || facts.hasAutoCompactLimit;
    const fingerprint = sha(JSON.stringify({ cli: cli.resolved, args, home: settings.codex.home, proxy: settings.proxy, p: p.proxy, key: p.apiKey ? sha(p.apiKey) : '', h: sha(JSON.stringify(headers)), env: sha(JSON.stringify(p.env ?? {})) }));
    return { key: `${THIRD_PARTY_ID}:${p.id}`, official: false, cli, args, env, fingerprint, catalog, defaultModel: def, fixWindow };
  }

  specFor(p: Provider): Promise<ServerSpec> {
    if (p.type === 'codex') return this.officialSpec();
    if (p.type === 'openai-responses' && engineOf(p) === 'codex') return this.providerSpec(p);
    throw new Error(`The provider “${p.name}” cannot run through Codex.`);
  }

  // ───── processes ─────

  private busy(srv: AppServer): boolean {
    if (srv.spec.official && this.loginId) return true;
    for (const r of this.runs.values()) if (r.server === srv && !r.finished) return true;
    return false;
  }

  async server(spec: ServerSpec): Promise<AppServer> {
    const cur = this.servers.get(spec.key);
    if (cur && !cur.exited) {
      if (cur.spec.fingerprint === spec.fingerprint || this.busy(cur)) {
        cur.lastUsed = Date.now();
        return cur;
      }
      // The launch configuration changed (settings, provider, config.toml): restart while idle.
      this.servers.delete(spec.key);
      cur.retired = true;
      cur.peer.close();
    }
    let p = this.starting.get(spec.key);
    if (!p) {
      p = this.spawn(spec).finally(() => this.starting.delete(spec.key));
      this.starting.set(spec.key, p);
    }
    return p;
  }

  private async spawn(spec: ServerSpec): Promise<AppServer> {
    const generation = this.generation;
    let srv: AppServer;
    // The command line never carries secrets (keys travel in the environment), so it is safe to show.
    if (/\bcodex\b/.test(process.env.SUPER_CODEX_DEBUG ?? '')) console.log(`[codex] starting ${spec.cli.resolved} ${spec.args.join(' ')}`);
    try {
      srv = new AppServer(spec, this);
    } catch (e) {
      throw new Error(`Codex could not be started (${spec.cli.resolved}): ${errMessage(e)}`);
    }
    try {
      srv.info = await srv.peer.request<InitializeResponse>(
        'initialize',
        {
          clientInfo: { name: 'super_codex', title: 'Super Codex', version: appVersion() },
          capabilities: { experimentalApi: false, requestAttestation: false, optOutNotificationMethods: ['mcpServer/startupStatus/updated', 'remoteControl/status/changed', 'thread/readState/changed', 'rawResponseItem/completed', 'rawResponse/completed'] },
        },
        30_000,
      );
    } catch (e) {
      srv.peer.close();
      throw new Error(`Codex app-server did not start: ${errMessage(e)}`);
    }
    // Codex was stopped (switched off) while this process was starting: it must not stay behind.
    if (this.closing || generation !== this.generation) {
      srv.retired = true;
      srv.peer.close();
      throw new Error('Codex was stopped while it was starting.');
    }
    srv.peer.notify('initialized');
    this.servers.set(spec.key, srv);
    this.watchIdle();
    return srv;
  }

  // ───── idle processes ─────
  //
  // An app-server that has nothing to do is another program sitting in memory for no reason.
  // It is closed after a while; the next turn (or a look at the account) starts one again,
  // and Codex resumes the thread from its own record.

  private watchIdle(): void {
    if (this.idleTimer || !this.idleMs || this.closing) return;
    this.idleTimer = setTimeout(
      () => {
        this.idleTimer = undefined;
        this.stopIdle();
        if (this.servers.size) this.watchIdle();
      },
      Math.max(20, Math.min(this.idleMs, this.spareIdleMs || this.idleMs, 30_000)),
    );
    this.idleTimer.unref?.();
  }

  /** Close the app-servers that have been idle long enough. Returns how many were closed. */
  stopIdle(now = Date.now()): number {
    let n = 0;
    for (const srv of [...this.servers.values()]) {
      // In use: a turn, or a sign-in the user has not finished.
      if (this.busy(srv)) {
        srv.lastUsed = now;
        continue;
      }
      // Holding no thread, it was only started to look at the account: nothing is lost by closing it soon.
      const limit = srv.loaded.size ? this.idleMs : Math.min(this.idleMs, this.spareIdleMs || this.idleMs);
      if (!limit || now - srv.lastUsed < limit) continue;
      this.servers.delete(srv.spec.key);
      srv.retired = true;
      srv.peer.close();
      void Promise.race([srv.closed, new Promise((r) => setTimeout(r, 2500).unref?.())]).then(() => {
        if (srv.proc.exitCode === null) killTree(srv.proc);
      });
      n++;
    }
    return n;
  }

  onExit(srv: AppServer, code: number | null, tail: string): void {
    srv.exited = true;
    if (this.servers.get(srv.spec.key) === srv) this.servers.delete(srv.spec.key);
    const why = tail.trim().split('\n').slice(-3).join(' | ');
    for (const r of [...this.runs.values()]) {
      if (r.server === srv && !r.finished) r.finish({ status: 'failed', error: `Codex exited unexpectedly${code === null ? '' : ` (code ${code})`}${why ? `: ${why}` : ''}` });
    }
    if (srv.spec.official && this.loginId) {
      this.loginId = undefined;
      if (this.st.login?.state === 'pending') this.st.login = { state: 'signed_out' };
      this.changed();
    }
    if (!this.closing && !srv.retired && code) console.error(`[codex] app-server (${srv.spec.key}) exited with code ${code}${why ? `: ${why}` : ''}`);
  }

  onNotification(srv: AppServer, method: string, params: any): void {
    if (method.startsWith('account/')) {
      if (srv.spec.official) this.onAccountEvent(method, params);
      return;
    }
    const tid = params?.threadId ?? params?.conversationId;
    const run = typeof tid === 'string' ? this.runs.get(tid) : undefined;
    if (run && run.server === srv) {
      run.onNotification(method, params);
      return;
    }
    if ((method === 'configWarning' || method === 'deprecationNotice') && params?.summary && !this.warned.has(params.summary)) {
      this.warned.add(params.summary);
      console.warn(`[codex] ${params.summary}${params.details ? ` — ${params.details}` : ''}`);
    }
  }

  async onRequest(srv: AppServer, method: string, params: any): Promise<unknown> {
    const tid = params?.threadId ?? params?.conversationId;
    const run = typeof tid === 'string' ? this.runs.get(tid) : undefined;
    if (run && run.server === srv && !run.finished) return run.onRequest(method, params);
    // Nobody is there to answer: refuse rather than leave Codex waiting.
    switch (method) {
      case 'item/commandExecution/requestApproval':
      case 'item/fileChange/requestApproval':
        return { decision: 'decline' };
      case 'execCommandApproval':
      case 'applyPatchApproval':
        return { decision: 'abort' };
      case 'item/permissions/requestApproval':
        return { permissions: {}, scope: 'turn' };
      case 'item/tool/requestUserInput':
        return { answers: {} };
      case 'mcpServer/elicitation/request':
        return { action: 'decline', content: null, _meta: null };
      default:
        throw new RpcError(-32601, `Super Codex does not handle ${method}`);
    }
  }

  async shutdown(): Promise<void> {
    this.closing = true;
    // Processes still starting close themselves when they are up (see `spawn`).
    this.generation++;
    if (this.accountTimer) clearTimeout(this.accountTimer);
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = undefined;
    for (const r of this.runs.values()) r.finish({ status: 'interrupted' });
    const all = [...this.servers.values()];
    this.servers.clear();
    await Promise.all(
      all.map(async (s) => {
        s.peer.close();
        await Promise.race([s.closed, new Promise((r) => setTimeout(r, 2500))]);
        if (s.proc.exitCode === null) killTree(s.proc);
      }),
    );
    this.closing = false;
  }

  // ───── account (official process only) ─────

  private onAccountEvent(method: string, p: any): void {
    if (method === 'account/rateLimits/updated') {
      const s = p?.rateLimits as RateLimitSnapshot | undefined;
      if (!s) return;
      this.limitPushes++;
      this.limits.set(s.limitId ?? this.mainLimit, s);
      this.applyLimits();
      return;
    }
    if (method === 'account/login/completed') {
      void this.loginCompleted(p);
      return;
    }
    if (method === 'account/updated') {
      // Coalesce bursts (Codex sends one per token refresh).
      if (this.accountTimer) clearTimeout(this.accountTimer);
      this.accountTimer = setTimeout(() => {
        this.accountTimer = undefined;
        void this.reloadAccount(false);
      }, 250);
    }
  }

  private async loginCompleted(p: { loginId: string | null; success: boolean; error: string | null }): Promise<void> {
    if (p.loginId && this.loginId && p.loginId !== this.loginId) return;
    this.loginId = undefined;
    if (p.success) {
      await this.reloadAccount(true);
      return;
    }
    if (this.loginCancelled) this.loginCancelled = false;
    else this.st.login = { state: 'error', error: p.error || 'Sign-in did not complete.' };
    this.changed();
  }

  private async reloadAccount(withModels: boolean): Promise<void> {
    const srv = this.servers.get(OFFICIAL_KEY);
    if (!srv) return;
    try {
      await this.readAccount(srv);
      if (withModels) await this.readModels(srv);
      if (this.st.login?.state === 'signed_in') await this.readRateLimits(srv);
    } catch (e) {
      if (!srv.exited) console.error('[codex] account refresh failed:', errMessage(e));
    }
    this.changed();
  }

  private async readAccount(srv: AppServer): Promise<void> {
    const r = await srv.peer.request<GetAccountResponse>('account/read', { refreshToken: false }, 20_000);
    const a = r?.account;
    const pending = this.loginId !== undefined && this.st.login?.state === 'pending' ? this.st.login : undefined;
    if (!a) this.st.login = pending ?? { state: r?.requiresOpenaiAuth === false ? 'signed_in' : 'signed_out' };
    else if (a.type === 'chatgpt') this.st.login = { state: 'signed_in', account: a.email ?? undefined, plan: a.planType && a.planType !== 'unknown' ? a.planType : undefined, method: 'chatgpt' };
    else if (a.type === 'apiKey') this.st.login = { state: 'signed_in', account: 'API key', method: 'apiKey' };
    else this.st.login = { state: 'signed_in', method: a.type };
    if (this.st.login.state !== 'signed_in') {
      this.limits.clear();
      this.applyLimits(false);
    }
  }

  private async readModels(srv: AppServer): Promise<void> {
    const all: Model[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 10; page++) {
      const r: ModelListResponse = await srv.peer.request<ModelListResponse>('model/list', { cursor, limit: 100, includeHidden: false }, 30_000);
      all.push(...(r?.data ?? []));
      cursor = r?.nextCursor ?? null;
      if (!cursor) break;
    }
    const sorted = [...all.filter((m) => m.isDefault), ...all.filter((m) => !m.isDefault)];
    this.fastTiers.clear();
    for (const m of sorted) {
      const t = fastTier(m);
      if (t) this.fastTiers.set(m.model || m.id, t);
    }
    this.listed = sorted.map((m) => toModelInfo(m, srv.spec.catalog.get(m.model || m.id)));
    this.publishModels();
  }

  private refusedModels(): Map<string, number> {
    if (this.refused) return this.refused;
    this.refused = new Map();
    try {
      const saved = JSON.parse(fs.readFileSync(dataDir('runtime', 'codex-refused.json'), 'utf8')) as Record<string, number>;
      for (const [model, at] of Object.entries(saved)) if (typeof at === 'number') this.refused.set(model, at);
    } catch {
      /* nothing remembered */
    }
    return this.refused;
  }

  /** Publish the official model list, with models this account was refused moved to the end. */
  private publishModels(): void {
    const refused = this.refusedModels();
    const ok = this.listed.filter((m) => !refused.has(m.id));
    const no = this.listed.filter((m) => refused.has(m.id)).map((m) => ({ ...m, description: 'Not available to this account' }));
    this.runtime.registry.ensureBuiltin('codex', ok.length ? [...ok, ...no] : this.listed);
  }

  private saveRefused(): void {
    try {
      fs.mkdirSync(dataDir('runtime'), { recursive: true });
      fs.writeFileSync(dataDir('runtime', 'codex-refused.json'), JSON.stringify(Object.fromEntries(this.refusedModels())));
    } catch (e) {
      console.error('[codex] could not remember a refused model:', errMessage(e));
    }
    if (this.listed.length) this.publishModels();
  }

  /** The backend said the signed-in account cannot use this model: stop offering it first. */
  noteRefusedModel(model: string | undefined): void {
    if (!model) return;
    this.refusedModels().set(model, Date.now());
    this.saveRefused();
  }

  /** A turn went through: if the model had been refused before (the plan changed), it is back. */
  noteWorkingModel(model: string | undefined): void {
    if (model && this.refusedModels().delete(model)) this.saveRefused();
  }

  private async readRateLimits(srv: AppServer): Promise<void> {
    if (this.st.login?.method !== 'chatgpt') return;
    const pushes = this.limitPushes;
    const r = await srv.peer.request<GetAccountRateLimitsResponse>('account/rateLimits/read', { excludeResetCreditDetails: true }, 20_000);
    if (!r?.rateLimits) return;
    // Codex pushed fresher numbers while this read was in flight: keep those.
    if (pushes !== this.limitPushes) return;
    this.limits.clear();
    this.mainLimit = r.rateLimits.limitId ?? 'codex';
    this.limits.set(this.mainLimit, r.rateLimits);
    for (const [id, s] of Object.entries(r.rateLimitsByLimitId ?? {})) if (s && id !== this.mainLimit) this.limits.set(id, s);
    this.applyLimits(false);
  }

  private applyLimits(notify = true): void {
    const main = this.limits.get(this.mainLimit);
    const rest = [...this.limits.entries()].filter(([k]) => k !== this.mainLimit).map(([, v]) => v);
    const windows = rateLimitWindows(main ? [main, ...rest] : rest);
    this.st.rateLimits = windows.length ? windows : undefined;
    this.runtime.usage.setOfficial('codex', windows);
    if (notify) this.changed();
  }

  async refresh(): Promise<EngineStatus> {
    const loc = this.locate();
    if (!loc.cli) {
      this.st = { id: 'codex', label: 'Codex', installed: false, installHint: INSTALL_HINT, login: { state: 'unknown' }, error: loc.error };
      this.changed();
      return this.status();
    }
    const version = await codexVersion(loc.cli, this.baseEnv({}, OFFICIAL_STRIP)).catch(() => undefined);
    this.st = { id: 'codex', label: 'Codex', installed: true, version, path: loc.cli.resolved, login: this.st.login ?? { state: 'unknown' }, rateLimits: this.st.rateLimits };
    let srv: AppServer;
    try {
      srv = await this.server(await this.officialSpec());
    } catch (e) {
      this.st.error = errMessage(e);
      this.st.login = { state: 'unknown' };
      this.runtime.registry.ensureBuiltin('codex', []);
      this.changed();
      return this.status();
    }
    try {
      await this.readAccount(srv);
    } catch (e) {
      this.st.login = { state: 'error', error: errMessage(e) };
    }
    try {
      await this.readModels(srv);
    } catch (e) {
      console.error('[codex] model/list failed:', errMessage(e));
      this.runtime.registry.ensureBuiltin('codex', []);
    }
    try {
      await this.readRateLimits(srv);
    } catch (e) {
      console.error('[codex] rate limits unavailable:', errMessage(e));
    }
    this.changed();
    return this.status();
  }

  async login(method = 'chatgpt'): Promise<EngineStatus> {
    const srv = await this.server(await this.officialSpec());
    const device = method === 'device' || method === 'chatgptDeviceCode';
    if (!device && method !== 'chatgpt' && method !== 'browser') throw new HttpError(400, `Unknown sign-in method: ${method}`);
    if (this.loginId) {
      await srv.peer.request('account/login/cancel', { loginId: this.loginId }, 10_000).catch(() => {});
      this.loginId = undefined;
    }
    this.loginCancelled = false;
    const r = await srv.peer.request<LoginAccountResponse>('account/login/start', device ? { type: 'chatgptDeviceCode' } : { type: 'chatgpt' }, 30_000);
    if (r.type === 'chatgptDeviceCode') {
      this.loginId = r.loginId;
      this.st.login = { state: 'pending', method: 'device', authUrl: r.verificationUrl, userCode: r.userCode };
    } else if (r.type === 'chatgpt') {
      this.loginId = r.loginId;
      this.st.login = { state: 'pending', method: 'chatgpt', authUrl: r.authUrl };
    } else await this.readAccount(srv);
    this.changed();
    return this.status();
  }

  async cancelLogin(): Promise<EngineStatus> {
    const srv = this.servers.get(OFFICIAL_KEY);
    if (srv && this.loginId) {
      this.loginCancelled = true;
      await srv.peer.request('account/login/cancel', { loginId: this.loginId }, 10_000).catch(() => {});
    }
    this.loginId = undefined;
    this.st.login = { state: 'signed_out' };
    if (srv) await this.readAccount(srv).catch(() => {});
    this.changed();
    return this.status();
  }

  async logout(): Promise<EngineStatus> {
    const srv = await this.server(await this.officialSpec());
    await srv.peer.request('account/logout', undefined, 20_000);
    this.st.login = { state: 'signed_out' };
    this.limits.clear();
    this.applyLimits(false);
    this.changed();
    return this.status();
  }

  // ───── threads ─────

  fastTier(model: string | undefined): string {
    return (model && this.fastTiers.get(model)) || 'priority';
  }

  /** Permissions for this turn, degraded (with a notice) when the Windows sandbox is unusable. */
  async permissions(srv: AppServer, ctx: TurnContext): Promise<Permissions> {
    const perms = permissionsFor(ctx.thread);
    if (perms.sandbox === 'danger-full-access' || srv.info?.platformFamily !== 'windows') return perms;
    const status = await srv.sandboxStatus();
    if (status === 'ready') return perms;
    if (!this.sandboxNoticed.has(ctx.thread.id)) {
      this.sandboxNoticed.add(ctx.thread.id);
      await ctx.notice(
        'warn',
        `Codex's Windows sandbox is not set up (${status}), so commands run without sandboxing and Codex asks before anything not known to be safe. Run \`codex\` once in a terminal to set the sandbox up.`,
        'CODEX_SANDBOX',
      );
    }
    return { approvalPolicy: 'untrusted', sandbox: 'danger-full-access' };
  }

  threadConfig(spec: ServerSpec, model: string | undefined): Record<string, unknown> | undefined {
    if (!spec.fixWindow) return undefined;
    const entry = spec.catalog.get(model ?? spec.defaultModel ?? '');
    const w = typeof entry?.context_window === 'number' ? entry.context_window : undefined;
    return w ? { model_context_window: w, model_auto_compact_token_limit: Math.floor(w * 0.9) } : undefined;
  }

  /** Resume this conversation's Codex thread, or start a new one. */
  async ensureThread(srv: AppServer, ctx: TurnContext, perms: Permissions): Promise<string> {
    const spec = srv.spec;
    const st = ctx.thread.engineState ?? {};
    const model = modelParam(ctx);
    const prev = typeof st.codexThreadId === 'string' ? st.codexThreadId : undefined;
    const common = {
      cwd: ctx.cwd,
      modelProvider: spec.official ? OFFICIAL_KEY : THIRD_PARTY_ID,
      approvalPolicy: perms.approvalPolicy,
      approvalsReviewer: 'user',
      sandbox: perms.sandbox,
      model,
      config: this.threadConfig(spec, model),
      developerInstructions: ctx.settings.customInstructions?.trim() || undefined,
    };
    // What only applies when a thread is started or loaded (turns carry the rest themselves).
    const options = JSON.stringify([common.developerInstructions ?? '', common.config ?? null]);
    if (prev && st.codexProviderKey === spec.key) {
      if (srv.loaded.has(prev)) {
        if (srv.threadOptions.get(prev) === options) return prev;
        // Instructions or limits changed since it was loaded: unload it, and resume it with the new ones.
        srv.loaded.delete(prev);
        await srv.peer.request('thread/unsubscribe', { threadId: prev }, 10_000).catch(() => {});
      }
      try {
        const resumed = await srv.peer.request<ThreadStartResponse>('thread/resume', { threadId: prev, ...common, excludeTurns: true }, 60_000);
        checkProvider(resumed, common.modelProvider);
        srv.loaded.add(prev);
        srv.threadOptions.set(prev, options);
        return prev;
      } catch (e) {
        if (ctx.signal.aborted) throw e;
        await ctx.notice('warn', `The earlier Codex session could not be resumed (${errMessage(e)}); continuing in a new one.`, 'CODEX_RESUME');
      }
    } else if (prev) {
      await ctx.notice('info', 'The provider changed, so Codex starts a new session for this conversation.', 'CODEX_NEW_SESSION');
    }
    // A native import ID points at a moving source. Start from the local transcript
    // through the standard handoff path so later source turns cannot enter this thread.
    const r = await srv.peer.request<ThreadStartResponse>('thread/start', common, 60_000);
    checkProvider(r, common.modelProvider);
    srv.loaded.add(r.thread.id);
    srv.threadOptions.set(r.thread.id, options);
    ctx.setEngineState({ codexThreadId: r.thread.id, codexProviderKey: spec.key, codexTurns: [], codexTotalTokens: 0, codexFast: false, codexSeen: undefined });
    return r.thread.id;
  }

  async forget(threadId: ID): Promise<void> {
    const st = this.runtime.store.threads.get(threadId)?.engineState;
    const tid = str(st?.codexThreadId);
    if (!tid) return;
    const run = this.runs.get(tid);
    if (run) run.requestInterrupt();
    const srv = this.servers.get(String(st?.codexProviderKey ?? ''));
    srv?.threadOptions.delete(tid);
    if (srv?.loaded.delete(tid)) await srv.peer.request('thread/unsubscribe', { threadId: tid }, 10_000).catch(() => {});
  }

  activeRun(thread: Thread): TurnRun | undefined {
    const tid = str(thread.engineState?.codexThreadId);
    const run = tid ? this.runs.get(tid) : undefined;
    return run && !run.finished ? run : undefined;
  }

  serverFor(key: string): AppServer | undefined {
    return this.servers.get(key);
  }
}

function modelParam(ctx: TurnContext): string | undefined {
  const id = ctx.resolved.model.id;
  return id && id !== CLI_DEFAULT_MODEL ? id : undefined;
}

// ───────────────────────────── engine ─────────────────────────────

export class CodexEngine implements Engine {
  readonly id = 'codex' as const;
  private readonly host: CodexHost;

  constructor(host: CodexHost) {
    this.host = host;
  }

  async runTurn(ctx: TurnContext): Promise<TurnOutcome> {
    return this.run(ctx, 'turn');
  }

  async compact(ctx: TurnContext): Promise<TurnOutcome> {
    const st = ctx.thread.engineState ?? {};
    if (!str(st.codexThreadId)) {
      await ctx.notice('info', 'There is nothing to compact yet.');
      return { status: 'completed' };
    }
    return this.run(ctx, 'compact');
  }

  private async run(ctx: TurnContext, mode: 'turn' | 'compact'): Promise<TurnOutcome> {
    if (ctx.signal.aborted) return { status: 'interrupted' };
    const host = this.host;
    const spec = await host.specFor(ctx.resolved.provider);
    if (mode === 'compact' && ctx.thread.engineState?.codexProviderKey !== spec.key) {
      await ctx.notice('info', 'There is nothing to compact yet.');
      return { status: 'completed' };
    }
    const srv = await host.server(spec);
    const perms = await host.permissions(srv, ctx);
    let threadId = await host.ensureThread(srv, ctx, perms);
    if (ctx.signal.aborted) return { status: 'interrupted' };

    let run = new TurnRun(host, srv, threadId, ctx, mode);
    host.runs.set(threadId, run);
    const onAbort = () => run.requestInterrupt();
    ctx.signal.addEventListener('abort', onAbort, { once: true });
    try {
      const start = async (): Promise<void> => {
        if (mode === 'compact') {
          await srv.peer.request('thread/compact/start', { threadId }, 60_000);
          return;
        }
        const model = modelParam(ctx);
        const st = ctx.thread.engineState ?? {};
        const fast = spec.official && ctx.thread.fast;
        // Turns this Codex session has not seen (imported, or run by another engine) go in front as text.
        const known = Array.isArray(st.codexTurns) ? (st.codexTurns as [string, string][]) : [];
        const seen = str(st.codexSeen) ?? known[known.length - 1]?.[0];
        const preamble = handoffText(await unseenItems(ctx, seen));
        const params: Record<string, unknown> = {
          threadId,
          input: userInputs(preamble ? { ...ctx.input, text: withHandoff(preamble, ctx.input.text) } : ctx.input, ctx.thread.planMode),
          cwd: ctx.cwd,
          approvalPolicy: perms.approvalPolicy,
          approvalsReviewer: 'user',
          sandboxPolicy: sandboxPolicy(perms.sandbox),
          summary: 'auto',
        };
        if (model) params.model = model;
        if (ctx.thread.effort && ctx.thread.effort !== 'off') params.effort = ctx.thread.effort;
        if (fast) params.serviceTier = host.fastTier(model);
        else if (st.codexFast) params.serviceTier = null; // back to the standard tier
        const res = await srv.peer.request<{ turn: Turn }>('turn/start', params, 120_000);
        if (spec.official && !!st.codexFast !== !!fast) ctx.setEngineState({ codexFast: !!fast });
        if (res?.turn?.id) {
          run.setTurnId(res.turn.id);
          const turns = Array.isArray(ctx.thread.engineState?.codexTurns) ? (ctx.thread.engineState!.codexTurns as [string, string][]) : [];
          ctx.setEngineState({ codexTurns: [...turns, [ctx.turnId, res.turn.id]].slice(-500) });
        }
        ctx.setEngineState({ codexSeen: ctx.turnId });
      };
      try {
        await start();
      } catch (e) {
        // The process may have dropped the thread (restart, unload): resume once and retry.
        if (!(e instanceof RpcError) || !/thread|not found|not loaded|unknown/i.test(e.message) || ctx.signal.aborted || mode === 'compact') throw e;
        srv.loaded.delete(threadId);
        host.runs.delete(threadId);
        threadId = await host.ensureThread(srv, ctx, perms);
        run = new TurnRun(host, srv, threadId, ctx, mode);
        host.runs.set(threadId, run);
        await start();
      }
      return await run.done;
    } catch (e) {
      if (ctx.signal.aborted) return { status: 'interrupted' };
      throw e;
    } finally {
      ctx.signal.removeEventListener('abort', onAbort);
      run.dispose();
      if (host.runs.get(threadId) === run) host.runs.delete(threadId);
    }
  }

  async steer(thread: Thread, input: TurnInput): Promise<boolean> {
    const run = this.host.activeRun(thread);
    if (!run || run.mode !== 'turn' || !run.turnId) return false;
    try {
      await run.server.peer.request('turn/steer', { threadId: run.threadId, input: userInputs(input), expectedTurnId: run.turnId }, 30_000);
      return true;
    } catch {
      return false;
    }
  }

  async interrupt(thread: Thread): Promise<void> {
    this.host.activeRun(thread)?.requestInterrupt();
  }

  async fork(from: Thread, to: Thread, keepItems: Item[]): Promise<void> {
    const st = from.engineState ?? {};
    const tid = str(st.codexThreadId);
    if (!tid || !keepItems.length) return;
    const provider = from.model ? this.host.runtime.registry.resolve(from.model)?.provider : undefined;
    if (!provider) return;
    // The copy forks Codex's thread at the last kept turn Codex ran (never later). Kept turns after
    // it, run elsewhere (compaction, another engine), reach the copy as a text record.
    const turns = Array.isArray(st.codexTurns) ? (st.codexTurns as [string, string][]) : [];
    const kept = new Set(keepItems.map((i) => i.turnId));
    let idx = -1;
    for (let i = turns.length - 1; i >= 0 && idx < 0; i--) if (kept.has(turns[i][0])) idx = i;
    // No turn of its own: a thread that only holds an imported conversation, which the copy keeps whole.
    const seen = idx >= 0 ? turns[idx][0] : !turns.length ? str(st.codexSeen) : undefined;
    // Otherwise everything Codex ran comes after the fork point: the copy starts a session of its own.
    if (!seen || !kept.has(seen)) return;
    try {
      const spec = await this.host.specFor(provider);
      if (spec.key !== st.codexProviderKey) return;
      const srv = await this.host.server(spec);
      const lastTurnId = idx >= 0 && idx < turns.length - 1 ? turns[idx][1] : undefined;
      const modelProvider = spec.official ? OFFICIAL_KEY : THIRD_PARTY_ID;
      const r = await srv.peer.request<ThreadStartResponse>('thread/fork', { threadId: tid, modelProvider, ...(lastTurnId ? { lastTurnId } : {}), excludeTurns: true }, 60_000);
      checkProvider(r, modelProvider);
      // Loaded without this app's thread options: the first turn resumes it with them (see `ensureThread`).
      srv.loaded.add(r.thread.id);
      to.engineState = { codexThreadId: r.thread.id, codexProviderKey: spec.key, codexTurns: idx >= 0 ? turns.slice(0, idx + 1) : [], codexSeen: seen };
    } catch (e) {
      // The copy still works; Codex just starts it without the earlier context.
      console.error('[codex] thread/fork failed:', errMessage(e));
      to.engineState = undefined;
    }
  }

  async dispose(threadId: ID): Promise<void> {
    await this.host.forget(threadId);
  }

  async shutdown(): Promise<void> {
    await this.host.shutdown();
  }

  /** Close app-servers that have had nothing to do for long enough (see `CodexHostOptions.idleMs`). */
  stopIdle(now?: number): number {
    return this.host.stopIdle(now);
  }
}

// ───────────────────────────── controller ─────────────────────────────

export class CodexController implements EngineController {
  readonly id = 'codex' as const;
  private readonly host: CodexHost;

  constructor(host: CodexHost) {
    this.host = host;
  }

  status(): EngineStatus {
    return this.host.status();
  }

  refresh(): Promise<EngineStatus> {
    return this.host.refresh();
  }

  login(method?: string): Promise<EngineStatus> {
    return this.host.login(method);
  }

  cancelLogin(): Promise<EngineStatus> {
    return this.host.cancelLogin();
  }

  logout(): Promise<EngineStatus> {
    return this.host.logout();
  }

  /** Switched off: the app-server processes go; switching it on again starts them when needed. */
  stop(): Promise<void> {
    return this.host.shutdown();
  }
}

export function createCodexRuntime(deps: { runtime: Runtime; manager: EngineManager }, opts: CodexHostOptions = {}): { engine: CodexEngine; controller: CodexController } {
  const host = new CodexHost(deps.runtime, deps.manager, opts);
  return { engine: new CodexEngine(host), controller: new CodexController(host) };
}

export async function register(deps: { runtime: Runtime; manager: EngineManager }): Promise<void> {
  const { engine, controller } = createCodexRuntime(deps);
  deps.runtime.registerEngine(engine);
  deps.manager.register(controller);
}
